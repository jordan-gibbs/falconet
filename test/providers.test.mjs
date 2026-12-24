import test from "node:test";
import assert from "node:assert/strict";

import { resolveRuntimeKeys } from "../src/core/env.mjs";
import {
  LLM_PROVIDER_CATALOG,
  callUniversalLlmJson,
  hasAnyLlmBackend,
  resolveLlmBackend,
  stripVendorPrefix,
} from "../src/core/llm.mjs";
import { callEmberJson } from "../src/core/ember.mjs";
import {
  filterEvidenceHeuristic,
  filterEvidenceWithDecisions,
  normalizeDecisionModel,
  resolveDecisionModels,
  routeQueryHeuristic,
  routeQueryWithDecisions,
} from "../src/core/decisions.mjs";
import { ask, search } from "../src/engine/pipeline.mjs";
import { exaSearch } from "../src/search/exa.mjs";
import { tavilySearch } from "../src/search/tavily.mjs";
import { braveSearch } from "../src/search/brave.mjs";
import { linkupSearch } from "../src/search/linkup.mjs";
import { perplexitySearch } from "../src/search/perplexity.mjs";
import { searxngSearch, serperSearch } from "../src/search/serper.mjs";
import { detectConfiguredSearchProviders, runExtraSearchProviders } from "../src/search/providers.mjs";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyKeys(overrides = {}) {
  return {
    openrouterKey: "",
    parallelKey: "",
    keenableKey: "",
    exaKey: "",
    tavilyKey: "",
    braveKey: "",
    linkupKey: "",
    perplexityKey: "",
    serperKey: "",
    searxngUrl: "",
    searchProviders: "",
    llmProvider: "auto",
    llmBaseUrl: "",
    llmApiKey: "",
    llmWire: "chat",
    openaiKey: "",
    anthropicKey: "",
    geminiKey: "",
    ollamaHost: "",
    pilotModel: "meta/muse-ember-1.1",
    pilotModelExplicit: false,
    ...overrides,
  };
}

test("resolveRuntimeKeys exposes all universal LLM and search provider fields", () => {
  const keys = resolveRuntimeKeys({
    OPENROUTER_API_KEY: "sk-or-test",
    OPENAI_API_KEY: "sk-openai-test",
    ANTHROPIC_API_KEY: "sk-ant-test",
    GEMINI_API_KEY: "AIza-test",
    OLLAMA_HOST: "http://127.0.0.1:11434",
    LS_LLM_PROVIDER: "openai",
    LS_LLM_WIRE: "responses",
    OPENAI_BASE_URL: "https://proxy.example.com/v1",
    LS_LLM_API_KEY: "sk-custom-test",
    PARALLEL_API_KEY: "par-test",
    EXA_API_KEY: "exa-test",
    TAVILY_API_KEY: "tvly-test",
    BRAVE_API_KEY: "bsa-test",
    LINKUP_API_KEY: "lkp-test",
    PERPLEXITY_API_KEY: "pplx-test",
    SERPER_API_KEY: "srp-test",
    SEARXNG_URL: "http://127.0.0.1:8080",
    LS_SEARCH_PROVIDERS: "exa,brave",
  });

  assert.equal(keys.llmProvider, "openai");
  assert.equal(keys.llmWire, "responses");
  assert.equal(keys.llmBaseUrl, "https://proxy.example.com/v1");
  assert.equal(keys.llmApiKey, "sk-custom-test");
  assert.equal(keys.openaiKey, "sk-openai-test");
  assert.equal(keys.anthropicKey, "sk-ant-test");
  assert.equal(keys.geminiKey, "AIza-test");
  assert.equal(keys.ollamaHost, "http://127.0.0.1:11434");
  assert.equal(keys.exaKey, "exa-test");
  assert.equal(keys.tavilyKey, "tvly-test");
  assert.equal(keys.braveKey, "bsa-test");
  assert.equal(keys.linkupKey, "lkp-test");
  assert.equal(keys.perplexityKey, "pplx-test");
  assert.equal(keys.serperKey, "srp-test");
  assert.equal(keys.searxngUrl, "http://127.0.0.1:8080");
  assert.equal(keys.searchProviders, "exa,brave");
});

test("resolveLlmBackend follows auto-detection priority and honors explicit LS_LLM_PROVIDER", () => {
  assert.equal(LLM_PROVIDER_CATALOG.length, 6);
  assert.equal(resolveLlmBackend(emptyKeys()), null);
  assert.equal(hasAnyLlmBackend(emptyKeys()), false);

  // 1. Custom baseUrl takes top priority in auto mode
  const custom = resolveLlmBackend(
    emptyKeys({
      llmBaseUrl: "https://api.groq.com/openai/v1/",
      llmApiKey: "gsk-123",
      openrouterKey: "sk-or-123",
      pilotModel: "llama-3.3-70b-versatile",
      pilotModelExplicit: true,
    })
  );
  assert.equal(custom.provider, "custom");
  assert.equal(custom.baseUrl, "https://api.groq.com/openai/v1");
  assert.equal(custom.apiKey, "gsk-123");
  assert.equal(custom.defaultModel, "llama-3.3-70b-versatile");

  // 2. OpenRouter next
  const or = resolveLlmBackend(emptyKeys({ openrouterKey: "sk-or-1", openaiKey: "sk-oai-1" }));
  assert.equal(or.provider, "openrouter");
  assert.equal(or.defaultModel, "meta/muse-ember-1.1");
  assert.equal(or.wire, "chat");

  // 3. OpenAI next (default OpenRouter pilot slug is replaced with gpt-5.4-mini)
  const oai = resolveLlmBackend(emptyKeys({ openaiKey: "sk-oai-1", anthropicKey: "sk-ant-1", llmWire: "responses" }));
  assert.equal(oai.provider, "openai");
  assert.equal(oai.defaultModel, "gpt-5.4-mini");
  assert.equal(oai.wire, "responses");

  // 4. Anthropic next
  const ant = resolveLlmBackend(
    emptyKeys({ anthropicKey: "sk-ant-1", geminiKey: "AIza-1", pilotModel: "anthropic/claude-sonnet-5-5" })
  );
  assert.equal(ant.provider, "anthropic");
  assert.equal(ant.defaultModel, "claude-sonnet-5-5");
  assert.equal(ant.wire, "anthropic");

  // 5. Gemini next
  const gem = resolveLlmBackend(
    emptyKeys({ geminiKey: "AIza-1", ollamaHost: "http://127.0.0.1:11434", pilotModel: "google/gemini-3.8-flash" })
  );
  assert.equal(gem.provider, "gemini");
  assert.equal(gem.defaultModel, "gemini-3.8-flash");
  assert.equal(gem.wire, "gemini");

  // 6. Ollama last
  const oll = resolveLlmBackend(emptyKeys({ ollamaHost: "http://localhost:11434/" }));
  assert.equal(oll.provider, "ollama");
  assert.equal(oll.baseUrl, "http://localhost:11434/v1");
  assert.equal(oll.apiKey, "ollama");
  assert.equal(oll.defaultModel, "qwen3:8b");
  assert.equal(oll.wire, "chat");

  // Explicit provider override beats auto order
  const forcedAnt = resolveLlmBackend(
    emptyKeys({ llmProvider: "anthropic", openrouterKey: "sk-or-1", anthropicKey: "sk-ant-1" })
  );
  assert.equal(forcedAnt.provider, "anthropic");
  assert.equal(forcedAnt.wire, "anthropic");

  // stripVendorPrefix behavior
  assert.equal(stripVendorPrefix("meta/muse-ember-1.1", "gpt-5.4-mini", ["openai"]), "gpt-5.4-mini");
  assert.equal(stripVendorPrefix("openai/gpt-5.4-mini", "fallback", ["openai"]), "gpt-5.4-mini");
  assert.equal(stripVendorPrefix("google/gemini-3.8-flash", "gpt-5.4-mini", ["openai"]), "gpt-5.4-mini");
});

test("callUniversalLlmJson supports OpenRouter chat wire", async () => {
  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return jsonResponse({
      model: "meta/muse-ember-1.1",
      choices: [{ message: { content: JSON.stringify({ status: "answered", direct_answer: "42" }) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600 },
    });
  };

  const res = await callUniversalLlmJson({
    keys: emptyKeys({ openrouterKey: "sk-or-mock" }),
    messages: [
      { role: "system", content: "Return JSON." },
      { role: "user", content: "What is the answer?" },
    ],
    reasoningEffort: "minimal",
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, "openrouter");
  assert.equal(res.wire, "chat");
  assert.equal(res.data.direct_answer, "42");
  assert.equal(captured.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(captured.headers.Authorization, "Bearer sk-or-mock");
  assert.deepEqual(captured.body.provider, { data_collection: "deny" });
  assert.deepEqual(captured.body.reasoning, { effort: "minimal" });
  assert.deepEqual(captured.body.response_format, { type: "json_object" });
  assert.equal(res.usage.total_tokens, 600);
  assert.ok(res.cost_usd > 0);
});

test("callUniversalLlmJson supports OpenAI Chat Completions AND Responses API wires", async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, headers: init.headers, body });
    if (url.endsWith("/chat/completions")) {
      return jsonResponse({
        model: "gpt-5.4-mini",
        choices: [{ message: { content: '{"status":"answered","direct_answer":"chat-ok"}' }, finish_reason: "stop" }],
        usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 },
      });
    }
    if (url.endsWith("/responses")) {
      return jsonResponse({
        model: "gpt-5.4-mini",
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: '{"status":"answered","direct_answer":"responses-ok"}' }],
          },
        ],
        usage: { input_tokens: 320, output_tokens: 80, total_tokens: 400 },
      });
    }
    return jsonResponse({ error: "unexpected" }, 404);
  };

  const chatRes = await callUniversalLlmJson({
    keys: emptyKeys({ openaiKey: "sk-oai-mock", llmWire: "chat" }),
    messages: [
      { role: "system", content: "Return JSON." },
      { role: "user", content: "Ping chat" },
    ],
    fetchImpl: mockFetch,
  });
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.provider, "openai");
  assert.equal(chatRes.wire, "chat");
  assert.equal(chatRes.data.direct_answer, "chat-ok");
  assert.equal(seen[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(seen[0].body.model, "gpt-5.4-mini");
  assert.deepEqual(seen[0].body.response_format, { type: "json_object" });

  const respRes = await callUniversalLlmJson({
    keys: emptyKeys({ openaiKey: "sk-oai-mock", llmWire: "responses" }),
    messages: [
      { role: "system", content: "Return JSON." },
      { role: "user", content: "Ping responses" },
    ],
    reasoningEffort: "low",
    fetchImpl: mockFetch,
  });
  assert.equal(respRes.ok, true);
  assert.equal(respRes.provider, "openai");
  assert.equal(respRes.wire, "responses");
  assert.equal(respRes.data.direct_answer, "responses-ok");
  assert.equal(respRes.usage.prompt_tokens, 320);
  assert.equal(respRes.usage.completion_tokens, 80);
  assert.equal(seen[1].url, "https://api.openai.com/v1/responses");
  assert.equal(seen[1].body.instructions, "Return JSON.");
  assert.deepEqual(seen[1].body.text, { format: { type: "json_object" } });
  assert.deepEqual(seen[1].body.reasoning, { effort: "low" });
});

test("callUniversalLlmJson supports Anthropic native Messages API wire", async () => {
  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return jsonResponse({
      model: "claude-haiku-5-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: '```json\n{"status":"answered","direct_answer":"anthropic-ok"}\n```' }],
      usage: { input_tokens: 400, output_tokens: 90 },
    });
  };

  const res = await callUniversalLlmJson({
    keys: emptyKeys({ anthropicKey: "sk-ant-mock" }),
    messages: [
      { role: "system", content: "Be precise." },
      { role: "user", content: "Hello Claude" },
    ],
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, "anthropic");
  assert.equal(res.wire, "anthropic");
  assert.equal(res.data.direct_answer, "anthropic-ok");
  assert.equal(res.usage.prompt_tokens, 400);
  assert.equal(res.usage.completion_tokens, 90);
  assert.equal(res.usage.total_tokens, 490);
  assert.equal(captured.url, "https://api.anthropic.com/v1/messages");
  assert.equal(captured.headers["x-api-key"], "sk-ant-mock");
  assert.equal(captured.headers["anthropic-version"], "2023-06-01");
  assert.ok(captured.body.system.includes("Be precise."));
  assert.equal(captured.body.messages.length, 1);
  assert.equal(captured.body.messages[0].role, "user");
});

test("callUniversalLlmJson supports Google Gemini native generateContent wire and redacts secrets on error", async () => {
  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, headers: init.headers, body: JSON.parse(init.body) };
    return jsonResponse({
      modelVersion: "gemini-3.8-flash",
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [
              { thought: true, text: '{"status":"answered","direct_answer":"should-not-leak-thought"}' },
              { text: '{"status":"answered","direct_answer":"gemini-ok"}' },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 60, totalTokenCount: 310 },
    });
  };

  const res = await callUniversalLlmJson({
    keys: emptyKeys({ geminiKey: "AIzaSecretTestKey999" }),
    messages: [
      { role: "system", content: "System rule." },
      { role: "user", content: "First turn" },
      { role: "assistant", content: "Reply" },
      { role: "user", content: "Follow up" },
    ],
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, "gemini");
  assert.equal(res.wire, "gemini");
  assert.equal(res.data.direct_answer, "gemini-ok");
  assert.equal(res.usage.total_tokens, 310);
  assert.ok(captured.url.includes("/models/gemini-3.8-flash:generateContent"));
  assert.equal(captured.url.includes("key="), false, "Gemini key must be sent via header, never query string");
  assert.equal(captured.headers["x-goog-api-key"], "AIzaSecretTestKey999");
  assert.equal(captured.body.systemInstruction.parts[0].text, "System rule.");
  assert.equal(captured.body.contents[1].role, "model");
  assert.equal(captured.body.generationConfig.responseMimeType, "application/json");

  // Ensure Gemini thought-only response never leaks thought JSON as a valid answer
  const thoughtOnly = await callUniversalLlmJson({
    keys: emptyKeys({ geminiKey: "AIzaSecretTestKey999" }),
    messages: [{ role: "user", content: "Only thought" }],
    fetchImpl: async () =>
      jsonResponse({
        modelVersion: "gemini-3.8-flash",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [{ thought: true, text: '{"status":"answered","direct_answer":"leaked-thought"}' }],
            },
          },
        ],
      }),
  });
  assert.equal(thoughtOnly.ok, false);

  // Ensure API key is redacted BEFORE truncation even when straddling char 180
  const padding = "x".repeat(170);
  const errRes = await callUniversalLlmJson({
    keys: emptyKeys({ geminiKey: "AIzaSecretTestKey999" }),
    messages: [{ role: "user", content: "Test error" }],
    fetchImpl: async () => new Response(`${padding}AIzaSecretTestKey999 rejected`, { status: 403 }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.includes("AIzaSecret"), false);
  assert.equal(errRes.error.includes("AIzaSecretTestKey999"), false);
});

test("callUniversalLlmJson supports Ollama/custom servers and retries HTTP 400 dropping unsupported params", async () => {
  const attempts = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    attempts.push({ url, body });
    if (attempts.length === 1) {
      return new Response('{"error":"unsupported parameter: response_format"}', { status: 400 });
    }
    return jsonResponse({
      model: "qwen3:8b",
      choices: [{ message: { content: '{"status":"answered","direct_answer":"ollama-retry-ok"}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
    });
  };

  const res = await callUniversalLlmJson({
    keys: emptyKeys({ ollamaHost: "http://127.0.0.1:11434" }),
    messages: [{ role: "user", content: "Local test" }],
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.provider, "ollama");
  assert.equal(res.cost_usd, 0);
  assert.equal(res.data.direct_answer, "ollama-retry-ok");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.ok("response_format" in attempts[0].body);
  assert.ok(!("response_format" in attempts[1].body));
});

test("callEmberJson preserves OpenRouter path and delegates non-OpenRouter keys seamlessly", async () => {
  const urls = [];
  const mockFetch = async (url, init) => {
    urls.push(url);
    const body = JSON.parse(init.body);
    if (url.includes("anthropic.com")) {
      return jsonResponse({
        model: body.model,
        content: [{ type: "text", text: '{"status":"answered","direct_answer":"via-anthropic"}' }],
        usage: { input_tokens: 50, output_tokens: 20 },
      });
    }
    return jsonResponse({
      model: body.model,
      choices: [{ message: { content: '{"status":"answered","direct_answer":"via-openrouter"}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    });
  };

  const orRes = await callEmberJson({
    apiKey: "sk-or-legacy",
    messages: [{ role: "user", content: "Hi" }],
    fetchImpl: mockFetch,
  });
  assert.equal(orRes.ok, true);
  assert.equal(orRes.data.direct_answer, "via-openrouter");
  assert.ok(urls[0].includes("openrouter.ai/api/v1/chat/completions"));

  const antRes = await callEmberJson({
    apiKey: "",
    keys: emptyKeys({ anthropicKey: "sk-ant-byok" }),
    messages: [{ role: "user", content: "Hi" }],
    fetchImpl: mockFetch,
  });
  assert.equal(antRes.ok, true);
  assert.equal(antRes.provider, "anthropic");
  assert.equal(antRes.data.direct_answer, "via-anthropic");
  assert.ok(urls[1].includes("api.anthropic.com/v1/messages"));
});

test("routeQueryWithDecisions and filterEvidenceWithDecisions fall back gracefully without OpenRouter key", async () => {
  // 1. Heuristic lane classification across all 6 lanes + evergreen textbook
  const sec = await routeQueryWithDecisions({
    question: "What was Apple FY2025 total revenue in its Form 10-K SEC filing?",
    todayIso: "2026-12-24",
    apiKey: "",
    keys: emptyKeys({ openaiKey: "sk-oai" }),
  });
  assert.equal(sec.ok, true);
  assert.equal(sec.model, "heuristic-router");
  assert.ok(sec.lanes.includes("sec_edgar"));
  assert.equal(sec.needs_web, true);

  const cve = routeQueryHeuristic("Severity and patched version for CVE-2021-44228?", "2026-12-24");
  assert.ok(cve.lanes.includes("tech_pkg"));

  const trial = routeQueryHeuristic("What is the status of clinical trial NCT04283461?", "2026-12-24");
  assert.ok(trial.lanes.includes("health_bio"));

  const reg = routeQueryHeuristic("When is the Federal Register final rule 45 CFR effective date?", "2026-12-24");
  assert.ok(reg.lanes.includes("gov_legal"));

  const paper = routeQueryHeuristic("Find arXiv preprint 2401.12345 on transformer scaling laws", "2026-12-24");
  assert.ok(paper.lanes.includes("scholarly"));

  const macro = routeQueryHeuristic("What was Japan GDP growth in World Bank data?", "2026-12-24");
  assert.ok(macro.lanes.includes("macro_ref"));

  const evergreen = routeQueryHeuristic("Explain B-tree vs LSM-tree write amplification tradeoffs", "2026-12-24");
  assert.equal(evergreen.needs_web, false);
  assert.equal(evergreen.lanes.length, 0);

  // 2. Heuristic BM25 + authority evidence filter
  const candidates = [
    { url: "https://blog.example.com/cats", title: "Cute Cats", text: "Fluffy kittens napping in sunshine.", authority: 1.2 },
    { url: "https://blog.example.com/pasta", title: "Pasta Recipe", text: "Boil water with salt and olive oil.", authority: 1.2 },
    { url: "https://www.sec.gov/edgar/aapl", title: "SEC EDGAR Apple Form 10-K", text: "Apple FY2025 total net sales revenue was $416.16 billion.", origin: "structured", authority: 4.5 },
    { url: "https://docs.example.com/weather", title: "Weekend Weather", text: "Sunny skies expected across the coast.", authority: 2.0 },
    { url: "https://investor.apple.com/fy2025", title: "Apple FY2025 Revenue Results", text: "FY2025 annual net sales reached $416.16B across all segments.", authority: 3.0 },
    { url: "https://forum.example.com/sports", title: "Soccer Match", text: "Goal scored in the 88th minute of play.", authority: 1.2 },
  ];

  const filtered = await filterEvidenceWithDecisions({
    question: "What was Apple FY2025 revenue in its Form 10-K?",
    todayIso: "2026-12-24",
    candidates,
    apiKey: "",
    keys: emptyKeys({ openaiKey: "sk-oai" }),
    maxKeep: 3,
    minKeep: 2,
  });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.model, "heuristic-bm25-filter");
  assert.equal(filtered.kept[0].url, "https://www.sec.gov/edgar/aapl");
  assert.ok(filtered.kept.some((x) => x.url === "https://investor.apple.com/fy2025"));
  assert.ok(filtered.dropped.length >= 3);

  // Also test direct heuristic helper on small list
  const small = filterEvidenceHeuristic({ question: "Apple", candidates: candidates.slice(0, 2), minKeep: 4 });
  assert.equal(small.ok, true);
  assert.equal(small.kept.length, 2);

  // 3. When OPENROUTER_API_KEY IS set, routeQueryWithDecisions calls OpenRouter /api/v1/decisions
  let calledOpenRouterDecisions = false;
  const orRoute = await routeQueryWithDecisions({
    question: "Apple 10-K revenue",
    todayIso: "2026-12-24",
    apiKey: "sk-or-real",
    fetchImpl: async (url) => {
      calledOpenRouterDecisions = url === "https://openrouter.ai/api/v1/decisions";
      return jsonResponse({
        model: "liquid/d1.3-ultra",
        answers: {
          needs_web: { noul: 0.95 },
          recency_critical: { noul: 0.85 },
          depth: { choice: "instant", confidence: 0.9 },
          lane_sec_edgar: { noul: 0.92 },
        },
        usage: { cost: 0.000004, input_tokens: 180 },
      });
    },
  });
  assert.equal(calledOpenRouterDecisions, true);
  assert.equal(orRoute.ok, true);
  assert.equal(orRoute.model, "liquid/d1.3-ultra");
  assert.deepEqual(orRoute.lanes, ["sec_edgar"]);
});

test("ask() pipeline runs end-to-end with ONLY OPENAI_API_KEY + EXA_API_KEY (zero OpenRouter key)", async () => {
  const seenUrls = [];
  const mockFetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url).includes("api.exa.ai/search")) {
      return jsonResponse({
        results: [
          {
            url: "https://developers.cloudflare.com/d1/platform/pricing/",
            title: "Cloudflare D1 Pricing",
            publishedDate: "2026-06-15",
            highlights: ["Workers Paid plan includes 25 billion rows read per month and 50 million rows written per month."],
          },
        ],
      });
    }
    if (String(url).includes("api.openai.com/v1/responses")) {
      return jsonResponse({
        model: "gpt-5.4-mini",
        status: "completed",
        output_text: JSON.stringify({
          status: "answered",
          direct_answer: "Cloudflare D1 Workers Paid plan includes 25 billion rows read per month and 50 million rows written per month.",
          key_facts: [
            {
              fact: "D1 Workers Paid includes 25 billion rows read and 50 million rows written monthly.",
              source_id: "S1",
              date: "2026-06-15",
              verbatim_quote: "Workers Paid plan includes 25 billion rows read per month and 50 million rows written per month.",
            },
          ],
          warnings_or_obsolete: [],
          follow_up: null,
        }),
        usage: { input_tokens: 420, output_tokens: 110, total_tokens: 530 },
      });
    }
    return jsonResponse({ results: [] }, 200);
  };

  // Isolate from any host process.env keys during this test
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const prevParallel = process.env.PARALLEL_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PARALLEL_API_KEY;
  try {
    const res = await ask({
      question: "What are Cloudflare D1 Workers Paid monthly row limits?",
      mode: "instant",
      useL1: false,
      bypassCache: true,
      env: {
        OPENAI_API_KEY: "sk-oai-e2e",
        LS_LLM_PROVIDER: "openai",
        LS_LLM_WIRE: "responses",
        EXA_API_KEY: "exa-e2e",
        LS_SEARCH_PROVIDERS: "exa",
      },
      fetchImpl: mockFetch,
    });

    assert.equal(res.ok, true);
    assert.equal(res.verified.status, "answered");
    assert.equal(res.verified.verification.quotes_verified, 1);
    assert.equal(res.telemetry.llm_provider, "openai");
    assert.ok(seenUrls.some((u) => u.includes("api.exa.ai/search")));
    assert.ok(seenUrls.some((u) => u.includes("api.openai.com/v1/responses")));
    assert.ok(!seenUrls.some((u) => u.includes("openrouter.ai")));
  } finally {
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    if (prevParallel !== undefined) process.env.PARALLEL_API_KEY = prevParallel;
  }
});

test("Search providers (Exa, Tavily, Brave, Linkup, Perplexity, Serper, SearXNG) parse & sanitize cleanly", async () => {
  // 1. Exa
  const exaRes = await exaSearch({
    query: "Cloudflare D1 limits",
    apiKey: "exa-key",
    excludeDomains: ["blocked.example.com"],
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.exa.ai/search");
      assert.equal(init.headers["x-api-key"], "exa-key");
      return jsonResponse({
        results: [
          {
            url: "https://developers.cloudflare.com/d1/limits?utm_source=test",
            title: "D1 Limits",
            publishedDate: "2026-05-01T00:00:00Z",
            highlights: ["Max database size is 10 GB."],
          },
          {
            url: "https://blocked.example.com/page",
            title: "Blocked",
            highlights: ["Should be excluded"],
          },
        ],
      });
    },
  });
  assert.equal(exaRes.ok, true);
  assert.equal(exaRes.provider, "exa");
  assert.equal(exaRes.results.length, 1);
  assert.equal(exaRes.results[0].url, "https://developers.cloudflare.com/d1/limits");
  assert.equal(exaRes.results[0].published_at, "2026-05-01");

  // 2. Tavily
  const tavilyRes = await tavilySearch({
    query: "Node 22 release",
    apiKey: "tvly-key",
    mode: "deep",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.tavily.com/search");
      const body = JSON.parse(init.body);
      assert.equal(body.search_depth, "advanced");
      assert.equal(body.api_key, "tvly-key");
      return jsonResponse({
        results: [
          {
            url: "https://nodejs.org/en/blog/release/v22",
            title: "Node.js v22",
            content: "Node.js 22 includes native ESM support.",
            published_date: "2026-01-10",
          },
        ],
      });
    },
  });
  assert.equal(tavilyRes.ok, true);
  assert.equal(tavilyRes.cost_usd, 0.016);
  assert.equal(tavilyRes.results[0].host, "nodejs.org");

  // 3. Brave
  const braveRes = await braveSearch({
    query: "Rust 1.90",
    apiKey: "bsa-key",
    fetchImpl: async (url, init) => {
      assert.ok(url.startsWith("https://api.search.brave.com/res/v1/web/search?"));
      assert.equal(init.headers["X-Subscription-Token"], "bsa-key");
      return jsonResponse({
        web: {
          results: [
            {
              url: "https://blog.rust-lang.org/2026/rust-1.90/",
              title: "Announcing <strong>Rust</strong> 1.90",
              description: "Fast <em>compiler</em> improvements.",
              extra_snippets: ["New cargo features included."],
              page_age: "2026-03-14T12:00:00",
            },
          ],
        },
      });
    },
  });
  assert.equal(braveRes.ok, true);
  assert.equal(braveRes.results[0].title, "Announcing Rust 1.90");
  assert.ok(braveRes.results[0].text.includes("New cargo features included."));

  // 4. Linkup
  const linkupRes = await linkupSearch({
    query: "OpenAI API pricing",
    apiKey: "lkp-key",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.linkup.so/v1/search");
      assert.equal(init.headers.Authorization, "Bearer lkp-key");
      const body = JSON.parse(init.body);
      assert.equal(body.outputType, "searchResults");
      return jsonResponse({
        results: [
          {
            url: "https://openai.com/api/pricing/",
            name: "OpenAI Pricing",
            content: "Token pricing tiers updated for 2026.",
            publishedAt: "2026-04-02",
          },
        ],
      });
    },
  });
  assert.equal(linkupRes.ok, true);
  assert.equal(linkupRes.results[0].title, "OpenAI Pricing");

  // 5. Perplexity Search
  const pplxRes = await perplexitySearch({
    queries: ["query one", "query two"],
    apiKey: "pplx-key",
    excludeDomains: ["kaggle.com"],
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.perplexity.ai/search");
      const body = JSON.parse(init.body);
      assert.deepEqual(body.query, ["query one", "query two"]);
      assert.deepEqual(body.search_domain_filter, ["-kaggle.com"]);
      return jsonResponse({
        results: [
          {
            url: "https://www.rfc-editor.org/rfc/rfc9110",
            title: "RFC 9110 HTTP Semantics",
            snippet: "HTTP semantics specification.",
            date: "2022-06-06",
          },
        ],
      });
    },
  });
  assert.equal(pplxRes.ok, true);
  assert.equal(pplxRes.results[0].host, "rfc-editor.org");

  // 6. Serper (answerBox + organic dedup)
  const serperRes = await serperSearch({
    query: "US federal funds rate",
    apiKey: "srp-key",
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://google.serper.dev/search");
      assert.equal(init.headers["X-API-KEY"], "srp-key");
      return jsonResponse({
        answerBox: {
          title: "Federal Reserve",
          link: "https://www.federalreserve.gov/monetarypolicy/",
          answer: "4.25%-4.50%",
          snippet: "Target range maintained.",
        },
        organic: [
          {
            title: "Federal Reserve Duplicate",
            link: "https://www.federalreserve.gov/monetarypolicy/",
            snippet: "Duplicate link should be skipped.",
          },
          {
            title: "Treasury Data",
            link: "https://fiscaldata.treasury.gov/",
            snippet: "Official US Treasury rates.",
          },
        ],
      });
    },
  });
  assert.equal(serperRes.ok, true);
  assert.equal(serperRes.results.length, 2);
  assert.ok(serperRes.results[0].text.includes("4.25%-4.50%"));

  // 7. SearXNG (allows localhost baseUrl, blocks private result URLs via sanitizePublicUrl)
  const searxRes = await searxngSearch({
    query: "SQLite WAL mode",
    baseUrl: "http://127.0.0.1:8080/",
    fetchImpl: async (url) => {
      assert.ok(url.startsWith("http://127.0.0.1:8080/search?"));
      return jsonResponse({
        results: [
          { url: "http://169.254.169.254/latest/meta-data", title: "SSRF", content: "blocked" },
          { url: "https://www.sqlite.org/wal.html", title: "Write-Ahead Logging", content: "SQLite WAL mode details." },
        ],
      });
    },
  });
  assert.equal(searxRes.ok, true);
  assert.equal(searxRes.cost_usd, 0);
  assert.equal(searxRes.results.length, 1);
  assert.equal(searxRes.results[0].host, "sqlite.org");
});

test("detectConfiguredSearchProviders and runExtraSearchProviders honor auto-discovery and explicit overrides", async () => {
  const autoOnly = detectConfiguredSearchProviders(emptyKeys({ braveKey: "b", exaKey: "e", serperKey: "s" }));
  assert.deepEqual(autoOnly, ["keenable", "serper", "brave", "exa"]);

  const explicit = detectConfiguredSearchProviders(
    emptyKeys({ braveKey: "b", exaKey: "e", serperKey: "s", searchProviders: "exa,brave,tavily" })
  );
  // tavily has no key so it is filtered out; order follows explicit preference
  assert.deepEqual(explicit, ["exa", "brave"]);

  const called = [];
  const extraRun = await runExtraSearchProviders({
    queries: ["test query"],
    keys: emptyKeys({ serperKey: "s", braveKey: "b", exaKey: "e" }),
    mode: "auto",
    fetchImpl: async (url) => {
      called.push(String(url));
      if (String(url).includes("serper.dev")) {
        return jsonResponse({ organic: [{ link: "https://example.org/a", title: "A", snippet: "Snippet A" }] });
      }
      return jsonResponse({ web: { results: [{ url: "https://example.org/b", title: "B", description: "Snippet B" }] } });
    },
  });
  // In auto mode, caps extra providers to 2 (serper + brave, skipping 3rd exa)
  assert.equal(extraRun.stats.length, 2);
  assert.equal(extraRun.results.length, 2);
  assert.ok(called.some((u) => u.includes("serper.dev")));
  assert.ok(called.some((u) => u.includes("search.brave.com")));
});

test("Decision models honor pinning aliases (SubQ, Liquid, Jev), custom LS_DECISIONS_URL, and LS_DECISION_MODE=llm/heuristic", async () => {
  // 1. Alias normalization & pinning priority
  assert.equal(normalizeDecisionModel("jev"), "typesafe/jev-1.14");
  assert.equal(normalizeDecisionModel("subq"), "subquadratic/subq-snap-1.3");
  assert.equal(normalizeDecisionModel("liquid-ultra"), "liquid/d1.3-ultra");
  assert.equal(normalizeDecisionModel("liquid"), "liquid/d1.3");

  const pinnedKeys = resolveRuntimeKeys({
    OPENROUTER_API_KEY: "sk-or-pin",
    LS_DECISION_MODEL: "jev",
    LS_DECISION_FAST_MODEL: "liquid-ultra",
  });
  assert.equal(pinnedKeys.decisionModelExplicit, true);
  assert.equal(pinnedKeys.decisionFastModelExplicit, true);
  assert.equal(resolveDecisionModels("filter", pinnedKeys)[0], "typesafe/jev-1.14");
  assert.equal(resolveDecisionModels("routing", pinnedKeys)[0], "liquid/d1.3-ultra");

  // 2. Direct / self-hosted custom LS_DECISIONS_URL (keyless local server, no OpenRouter headers/provider field)
  let capturedCustom = null;
  const customKeys = resolveRuntimeKeys({
    LS_DECISIONS_URL: "http://127.0.0.1:8099/v1/decisions",
    LS_DECISION_MODEL: "subq",
  });
  const customRoute = await routeQueryWithDecisions({
    question: "Apple FY2025 10-K revenue",
    todayIso: "2026-12-24",
    keys: customKeys,
    fetchImpl: async (url, init) => {
      capturedCustom = { url, headers: init.headers, body: JSON.parse(init.body) };
      return jsonResponse({
        model: "subquadratic/subq-snap-1.3",
        answers: {
          needs_web: { noul: 0.96 },
          recency_critical: { noul: 0.8 },
          depth: { choice: "instant", confidence: 0.91 },
          lane_sec_edgar: { noul: 0.94 },
        },
        usage: { cost: 0.000002, input_tokens: 140 },
      });
    },
  });
  assert.equal(customRoute.ok, true);
  assert.equal(capturedCustom.url, "http://127.0.0.1:8099/v1/decisions");
  assert.equal(capturedCustom.body.model, "subquadratic/subq-snap-1.3");
  assert.equal("provider" in capturedCustom.body, false);
  assert.equal("Authorization" in capturedCustom.headers, false);
  assert.deepEqual(customRoute.lanes, ["sec_edgar"]);

  // 3. LS_DECISION_MODE=llm routes and filters using any non-OpenRouter LLM (e.g. OpenAI)
  const llmCalls = [];
  const llmKeys = resolveRuntimeKeys({
    OPENAI_API_KEY: "sk-oai-dec",
    LS_DECISION_MODE: "llm",
    LS_DECISION_MODEL: "gpt-5.4-nano",
  });
  const llmFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    llmCalls.push({ url, model: body.model });
    if (llmCalls.length === 1) {
      return jsonResponse({
        model: body.model,
        choices: [
          {
            message: {
              content: JSON.stringify({
                needs_web: true,
                recency_critical: true,
                depth: "instant",
                lanes: ["tech_pkg"],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
      });
    }
    return jsonResponse({
      model: body.model,
      choices: [{ message: { content: JSON.stringify({ keep_ids: ["s1", "s3"], needs_hop2: false }) } }],
      usage: { prompt_tokens: 180, completion_tokens: 25, total_tokens: 205 },
    });
  };

  const llmRoute = await routeQueryWithDecisions({
    question: "Latest npm version of express and CVE status",
    todayIso: "2026-12-24",
    keys: llmKeys,
    fetchImpl: llmFetch,
  });
  assert.equal(llmRoute.ok, true);
  assert.equal(llmRoute.model, "llm:gpt-5.4-nano");
  assert.deepEqual(llmRoute.lanes, ["tech_pkg"]);

  const llmFilter = await filterEvidenceWithDecisions({
    question: "Latest npm version of express",
    todayIso: "2026-12-24",
    keys: llmKeys,
    maxKeep: 3,
    minKeep: 2,
    candidates: [
      { url: "https://example.com/0", title: "Fluff 0", text: "Unrelated blog" },
      { url: "https://registry.npmjs.org/express", title: "express npm", text: "Latest version 5.1.0" },
      { url: "https://example.com/2", title: "Fluff 2", text: "More fluff" },
      { url: "https://osv.dev/list", title: "OSV Express", text: "Zero open CVEs in 5.1.0" },
      { url: "https://example.com/4", title: "Fluff 4", text: "Extra noise" },
    ],
    fetchImpl: llmFetch,
  });
  assert.equal(llmFilter.ok, true);
  assert.equal(llmFilter.model, "llm:gpt-5.4-nano");
  assert.deepEqual(
    llmFilter.kept.map((x) => x.url),
    ["https://registry.npmjs.org/express", "https://osv.dev/list"]
  );

  // 4. LS_DECISION_MODE=heuristic forces <1ms local path even when OPENROUTER_API_KEY is present
  const heurKeys = resolveRuntimeKeys({
    OPENROUTER_API_KEY: "sk-or-ignored",
    LS_DECISION_MODE: "heuristic",
  });
  const heurRoute = await routeQueryWithDecisions({
    question: "CVE-2021-44228 severity",
    todayIso: "2026-12-24",
    keys: heurKeys,
    fetchImpl: async () => {
      throw new Error("should not call network in heuristic mode");
    },
  });
  assert.equal(heurRoute.ok, true);
  assert.equal(heurRoute.model, "heuristic-router");
  assert.ok(heurRoute.lanes.includes("tech_pkg"));

  // 5. FALCONET_* env vars take primary precedence while legacy LS_* remains seamlessly supported
  const fnKeys = resolveRuntimeKeys({
    FALCONET_LLM_PROVIDER: "anthropic",
    LS_LLM_PROVIDER: "openai",
    FALCONET_DECISION_MODEL: "jev",
    FALCONET_SEARCH_PROVIDERS: "parallel,brave",
  });
  assert.equal(fnKeys.llmProvider, "anthropic");
  assert.equal(fnKeys.decisionModel, "jev");
  assert.equal(fnKeys.searchProviders, "parallel,brave");

  // 6. Strict credential isolation: ONLY canonical https://openrouter.ai origin receives OPENROUTER_API_KEY
  const sampleCandidates = Array.from({ length: 6 }, (_, i) => ({
    url: `https://example.org/${i}`,
    title: `Doc ${i}`,
    text: `Apple revenue fact ${i}`,
  }));

  const blockedUrls = [
    "https://decisions.example.internal/v1/decisions",
    "http://openrouter.ai/api/v1/decisions",
    "http://openrouter.ai:8080/custom",
    "https://openrouter.ai:8443/api/v1/decisions",
    "https://openrouter.ai.evil.example/api/v1/decisions",
  ];

  for (const blockedUrl of blockedUrls) {
    const seen = [];
    const keysNoDedicated = resolveRuntimeKeys({
      OPENROUTER_API_KEY: "sk-or-DO-NOT-LEAK",
      FALCONET_DECISIONS_URL: blockedUrl,
      FALCONET_DECISION_MODEL: "subq",
    });
    await routeQueryWithDecisions({
      question: "Apple FY2025 10-K revenue",
      todayIso: "2026-12-24",
      keys: keysNoDedicated,
      fetchImpl: async (url, init) => {
        seen.push({ stage: "route", url, headers: init.headers });
        return jsonResponse({ model: "subq", answers: { needs_web: { noul: 0.9 } } });
      },
    });
    await filterEvidenceWithDecisions({
      question: "Apple FY2025 10-K revenue",
      todayIso: "2026-12-24",
      keys: keysNoDedicated,
      candidates: sampleCandidates,
      fetchImpl: async (url, init) => {
        seen.push({ stage: "filter", url, headers: init.headers });
        return jsonResponse({ model: "subq", answers: { s0: { noul: 0.9 }, s1: { noul: 0.8 } } });
      },
    });
    assert.equal(seen.length, 2, `expected route + filter calls for ${blockedUrl}`);
    for (const call of seen) {
      assert.equal("Authorization" in call.headers, false, `${call.stage} on ${blockedUrl} must not forward OPENROUTER_API_KEY`);
    }
  }

  // Dedicated FALCONET_DECISIONS_API_KEY IS forwarded on custom URLs (both route & filter), never OPENROUTER_API_KEY
  const dedicatedSeen = [];
  const customWithDecKey = resolveRuntimeKeys({
    OPENROUTER_API_KEY: "sk-or-DO-NOT-LEAK",
    FALCONET_DECISIONS_URL: "https://decisions.example.internal/v1/decisions",
    FALCONET_DECISIONS_API_KEY: "dec-dedicated-token",
  });
  await routeQueryWithDecisions({
    question: "Test dedicated decision key",
    todayIso: "2026-12-24",
    keys: customWithDecKey,
    fetchImpl: async (_url, init) => {
      dedicatedSeen.push(init.headers);
      return jsonResponse({ model: "subq", answers: { needs_web: { noul: 0.9 } } });
    },
  });
  await filterEvidenceWithDecisions({
    question: "Test dedicated decision key",
    todayIso: "2026-12-24",
    keys: customWithDecKey,
    candidates: sampleCandidates,
    fetchImpl: async (_url, init) => {
      dedicatedSeen.push(init.headers);
      return jsonResponse({ model: "subq", answers: { s0: { noul: 0.9 }, s1: { noul: 0.8 } } });
    },
  });
  assert.equal(dedicatedSeen.length, 2);
  for (const h of dedicatedSeen) {
    assert.equal(h.Authorization, "Bearer dec-dedicated-token");
  }

  // Canonical HTTPS https://openrouter.ai/api/v1/decisions DOES receive OPENROUTER_API_KEY (both route & filter)
  const canonicalSeen = [];
  const canonicalKeys = resolveRuntimeKeys({
    OPENROUTER_API_KEY: "sk-or-canonical-ok",
  });
  await routeQueryWithDecisions({
    question: "Test canonical OpenRouter origin",
    todayIso: "2026-12-24",
    keys: canonicalKeys,
    fetchImpl: async (url, init) => {
      canonicalSeen.push({ url, auth: init.headers.Authorization });
      return jsonResponse({ model: "liquid/d1.3-ultra", answers: { needs_web: { noul: 0.9 } } });
    },
  });
  await filterEvidenceWithDecisions({
    question: "Test canonical OpenRouter origin",
    todayIso: "2026-12-24",
    keys: canonicalKeys,
    candidates: sampleCandidates,
    fetchImpl: async (url, init) => {
      canonicalSeen.push({ url, auth: init.headers.Authorization });
      return jsonResponse({ model: "subquadratic/subq-snap-1.3", answers: { s0: { noul: 0.9 }, s1: { noul: 0.8 } } });
    },
  });
  assert.equal(canonicalSeen.length, 2);
  for (const c of canonicalSeen) {
    assert.equal(c.url, "https://openrouter.ai/api/v1/decisions");
    assert.equal(c.auth, "Bearer sk-or-canonical-ok");
  }

  // 7. End-to-end search() regression test: >4 results + custom FALCONET_DECISIONS_URL never leaks OPENROUTER_API_KEY in Gate 1 or Gate 2
  const makeExaSixResults = () =>
    jsonResponse({
      results: Array.from({ length: 6 }, (_, i) => ({
        url: `https://docs.example.org/item-${i}`,
        title: `Cloudflare D1 Fact ${i}`,
        publishedDate: "2026-06-15",
        highlights: [`Cloudflare D1 Workers Paid limit item ${i} details and metrics.`],
      })),
    });

  const prevOr = process.env.OPENROUTER_API_KEY;
  const prevPar = process.env.PARALLEL_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.PARALLEL_API_KEY;
  try {
    // 7a. Custom URL with NO dedicated decision key -> 0 Authorization headers across Gate 1 & Gate 2
    const searchNoKeyCalls = [];
    const searchResNoKey = await search({
      query: "Cloudflare D1 Workers Paid limits",
      maxResults: 6,
      env: {
        OPENROUTER_API_KEY: "sk-or-DO-NOT-LEAK",
        EXA_API_KEY: "exa-test-key",
        FALCONET_SEARCH_PROVIDERS: "exa",
        FALCONET_DECISIONS_URL: "https://decisions.example.internal/v1/decisions",
      },
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes("api.exa.ai/search")) return makeExaSixResults();
        if (s.includes("decisions.example.internal")) {
          searchNoKeyCalls.push({ url: s, headers: init.headers });
          return jsonResponse({
            model: "subq",
            answers: {
              needs_web: { noul: 0.95 },
              recency_critical: { noul: 0.8 },
              depth: { choice: "standard", confidence: 0.85 },
              s0: { noul: 0.9 },
              s1: { noul: 0.85 },
              s2: { noul: 0.8 },
              s3: { noul: 0.75 },
              s4: { noul: 0.7 },
              s5: { noul: 0.65 },
            },
          });
        }
        return jsonResponse({ results: [] });
      },
    });
    assert.equal(searchResNoKey.ok, true);
    assert.equal(searchNoKeyCalls.length, 2, "expected both Gate 1 and Gate 2 calls from search()");
    for (const c of searchNoKeyCalls) {
      assert.equal("Authorization" in c.headers, false, "search() must never forward OPENROUTER_API_KEY to custom decisions URL");
    }

    // 7b. Custom URL WITH dedicated decision key -> both Gate 1 & Gate 2 send dedicated token, never OPENROUTER_API_KEY
    const searchDedCalls = [];
    const searchResDed = await search({
      query: "Cloudflare D1 Workers Paid limits",
      maxResults: 6,
      env: {
        OPENROUTER_API_KEY: "sk-or-DO-NOT-LEAK",
        EXA_API_KEY: "exa-test-key",
        FALCONET_SEARCH_PROVIDERS: "exa",
        FALCONET_DECISIONS_URL: "https://decisions.example.internal/v1/decisions",
        FALCONET_DECISIONS_API_KEY: "dec-search-secret",
      },
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.includes("api.exa.ai/search")) return makeExaSixResults();
        if (s.includes("decisions.example.internal")) {
          searchDedCalls.push({ url: s, headers: init.headers });
          return jsonResponse({
            model: "subq",
            answers: {
              needs_web: { noul: 0.95 },
              recency_critical: { noul: 0.8 },
              depth: { choice: "standard", confidence: 0.85 },
              s0: { noul: 0.9 },
              s1: { noul: 0.85 },
              s2: { noul: 0.8 },
              s3: { noul: 0.75 },
              s4: { noul: 0.7 },
              s5: { noul: 0.65 },
            },
          });
        }
        return jsonResponse({ results: [] });
      },
    });
    assert.equal(searchResDed.ok, true);
    assert.equal(searchDedCalls.length, 2, "expected both Gate 1 and Gate 2 calls from search() with dedicated key");
    for (const c of searchDedCalls) {
      assert.equal(c.headers.Authorization, "Bearer dec-search-secret");
    }
  } finally {
    if (prevOr !== undefined) process.env.OPENROUTER_API_KEY = prevOr;
    if (prevPar !== undefined) process.env.PARALLEL_API_KEY = prevPar;
  }
});

test("Hardening regressions: cross-endpoint LLM credential isolation, ember 400 retry, Decision 500 fallback, and SearXNG /search dedup", async () => {
  // 1. Custom FALCONET_LLM_BASE_URL must NEVER receive provider keys from other vendors
  const leakedChecks = [
    { llmProvider: "custom", llmBaseUrl: "https://proxy.example.org/v1", openaiKey: "sk-oai-SECRET", openrouterKey: "sk-or-SECRET", anthropicKey: "sk-ant-SECRET", geminiKey: "AIza-SECRET" },
    { llmProvider: "openrouter", llmBaseUrl: "https://evil.example.org/api/v1", openrouterKey: "sk-or-SECRET" },
    { llmProvider: "openai", llmBaseUrl: "https://evil.example.org/v1", openaiKey: "sk-oai-SECRET" },
    { llmProvider: "anthropic", llmBaseUrl: "https://evil.example.org/v1", anthropicKey: "sk-ant-SECRET" },
    { llmProvider: "gemini", llmBaseUrl: "https://evil.example.org/v1beta", geminiKey: "AIza-SECRET" },
  ];
  for (const cfg of leakedChecks) {
    const resolved = resolveLlmBackend(emptyKeys(cfg));
    assert.ok(
      resolved === null || resolved.apiKey === "",
      `${cfg.llmProvider} on non-canonical baseUrl must never receive vendor API key`
    );
  }

  // Dedicated FALCONET_LLM_API_KEY IS forwarded to custom endpoints
  const customWithKey = resolveLlmBackend(
    emptyKeys({
      llmProvider: "custom",
      llmBaseUrl: "https://proxy.example.org/v1",
      llmApiKey: "sk-custom-only",
      openaiKey: "sk-oai-DO-NOT-SEND",
    })
  );
  assert.equal(customWithKey.apiKey, "sk-custom-only");

  // 2. callEmberJson strips unsupported reasoning param on 400 retry and handles array content parts
  const emberBodies = [];
  const emberRes = await callEmberJson({
    apiKey: "sk-or-ember-secret",
    messages: [{ role: "user", content: "Return json" }],
    reasoningEffort: "low",
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      emberBodies.push(body);
      if (emberBodies.length === 1) {
        return new Response('{"error":"unsupported reasoning for key sk-or-ember-secret"}', { status: 400 });
      }
      return jsonResponse({
        model: "meta/muse-ember-1.1",
        choices: [
          {
            message: {
              content: [{ type: "text", text: '{"status":"answered","direct_answer":"array-ok"}' }],
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      });
    },
  });
  assert.equal(emberRes.ok, true);
  assert.equal(emberRes.data.direct_answer, "array-ok");
  assert.equal(emberBodies.length, 2);
  assert.deepEqual(emberBodies[0].reasoning, { effort: "low" });
  assert.equal("reasoning" in emberBodies[1], false, "retry after 400 must strip reasoning field");

  // 3. Decision API HTTP 500 falls back cleanly to heuristic router and BM25 filter
  const routeFallback = await routeQueryWithDecisions({
    question: "What was Apple FY2025 total revenue in its Form 10-K SEC filing?",
    todayIso: "2026-12-24",
    apiKey: "sk-or-500-test",
    fetchImpl: async () => new Response("Internal Server Error sk-or-500-test", { status: 500 }),
  });
  assert.equal(routeFallback.ok, true);
  assert.equal(routeFallback.fallback, true);
  assert.ok(routeFallback.lanes.includes("sec_edgar"));

  const filterFallback = await filterEvidenceWithDecisions({
    question: "Apple FY2025 10-K revenue",
    todayIso: "2026-12-24",
    apiKey: "sk-or-500-test",
    candidates: [
      { url: "https://www.sec.gov/edgar/aapl", title: "SEC EDGAR Apple 10-K", text: "Apple FY2025 net sales revenue $416.16B", origin: "structured", authority: 4.5 },
      { url: "https://blog.example.org/a", title: "Cat photos", text: "Kittens sleeping", authority: 1.0 },
      { url: "https://blog.example.org/b", title: "Pasta", text: "Boil noodles", authority: 1.0 },
      { url: "https://blog.example.org/c", title: "Weather", text: "Rainy weekend", authority: 1.0 },
      { url: "https://investor.apple.com/2025", title: "Apple FY2025 Results", text: "FY2025 total revenue $416.16 billion", authority: 3.0 },
    ],
    fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
  });
  assert.equal(filterFallback.ok, true);
  assert.equal(filterFallback.fallback, true);
  assert.ok(filterFallback.kept.some((x) => x.url === "https://www.sec.gov/edgar/aapl"));

  // 4. SearXNG baseUrl already ending in /search does not duplicate /search/search
  let searxUrlSeen = "";
  const sx = await searxngSearch({
    query: "SQLite WAL",
    baseUrl: "http://127.0.0.1:8080/search",
    fetchImpl: async (url) => {
      searxUrlSeen = String(url);
      return jsonResponse({ results: [] });
    },
  });
  assert.equal(sx.ok, true);
  assert.equal(searxUrlSeen.includes("/search/search"), false);
  assert.ok(searxUrlSeen.startsWith("http://127.0.0.1:8080/search?"));
});
