/**
 * Universal BYOK LLM JSON Client (`src/core/llm.mjs`).
 *
 * Supports every major LLM provider and wire protocol with ZERO npm dependencies
 * (pure Web-standard ESM; runs identically on Node >= 20 and Cloudflare Workers):
 *   - OpenRouter (`/api/v1/chat/completions`, default Muse Ember 1.1 + privacy deny)
 *   - OpenAI Chat Completions (`/v1/chat/completions`) AND Responses API (`/v1/responses`)
 *   - Anthropic native Messages API (`/v1/messages`)
 *   - Google Gemini native API (`/v1beta/models/{model}:generateContent`)
 *   - Ollama local (`/v1/chat/completions`)
 *   - Any custom OpenAI-compatible server (vLLM, LiteLLM, Groq, Cerebras, Fireworks, Together, DeepSeek, xAI)
 */
import { parseJsonObject, redactSecrets } from "./utils.mjs";

export const LLM_PROVIDER_CATALOG = [
  {
    id: "openrouter",
    label: "OpenRouter",
    wire: "chat",
    envVars: ["OPENROUTER_API_KEY"],
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "meta/muse-ember-1.1",
    notes: "Recommended: unlocks Muse Ember 1.1 ($0.07/1M in) + System-1 Decision Gate",
  },
  {
    id: "openai",
    label: "OpenAI",
    wire: "chat | responses",
    envVars: ["OPENAI_API_KEY"],
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4-mini",
    notes: "Supports Chat Completions (default) and Responses API (FALCONET_LLM_WIRE=responses)",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    wire: "anthropic",
    envVars: ["ANTHROPIC_API_KEY"],
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-haiku-5-5",
    notes: "Native Anthropic Messages API (anthropic-version: 2023-06-01)",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    wire: "gemini",
    envVars: ["GEMINI_API_KEY"],
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-3.8-flash",
    notes: "Native Gemini generateContent API with JSON responseMimeType",
  },
  {
    id: "ollama",
    label: "Ollama (Local)",
    wire: "chat",
    envVars: ["OLLAMA_HOST", "OLLAMA_API_KEY"],
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen3:8b",
    notes: "Zero-cost local inference via Ollama OpenAI-compatible /v1 endpoint",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible",
    wire: "chat | responses",
    envVars: ["FALCONET_LLM_BASE_URL", "OPENAI_BASE_URL", "FALCONET_LLM_API_KEY"],
    defaultBaseUrl: "",
    defaultModel: "gpt-5.4-mini",
    notes: "Works with vLLM, LiteLLM, Groq, Cerebras, Fireworks, Together, DeepSeek, xAI",
  },
];

// USD per 1M tokens (used for local cost estimation when provider omits explicit usage.cost)
export const UNIVERSAL_MODEL_RATES_PER_1M = {
  "meta/muse-ember-1.1": { in: 0.07, out: 0.35, cachedIn: 0.002 },
  "meta/muse-ember": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "openai/gpt-6-luna-pro": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "openai/gpt-6-luna": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "gpt-5.4-mini": { in: 0.15, out: 0.60, cachedIn: 0.015 },
  "openai/gpt-5.4-mini": { in: 0.15, out: 0.60, cachedIn: 0.015 },
  "gpt-5.4": { in: 2.00, out: 8.00, cachedIn: 0.20 },
  "openai/gpt-5.4": { in: 2.00, out: 8.00, cachedIn: 0.20 },
  "gpt-4o-mini": { in: 0.15, out: 0.60, cachedIn: 0.075 },
  "openai/gpt-4o-mini": { in: 0.15, out: 0.60, cachedIn: 0.075 },
  "claude-haiku-5-5": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "claude-haiku-5.5": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "anthropic/claude-haiku-5.5": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "claude-sonnet-5-5": { in: 3.0, out: 15.0, cachedIn: 0.3 },
  "claude-sonnet-5.5": { in: 3.0, out: 15.0, cachedIn: 0.3 },
  "anthropic/claude-sonnet-5.5": { in: 3.0, out: 15.0, cachedIn: 0.3 },
  "claude-opus-5-5": { in: 4.0, out: 20.0, cachedIn: 0.4 },
  "claude-opus-5.5": { in: 4.0, out: 20.0, cachedIn: 0.4 },
  "anthropic/claude-opus-5.5": { in: 4.0, out: 20.0, cachedIn: 0.4 },
  "deepseek/deepseek-v4.1-flash": { in: 0.13, out: 0.59, cachedIn: 0.02 },
  "gemini-3.8-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "google/gemini-3.8-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "gemini-3.7-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "google/gemini-3.7-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "gemini-2.5-flash": { in: 0.15, out: 0.60, cachedIn: 0.0375 },
  "google/gemini-2.5-flash": { in: 0.15, out: 0.60, cachedIn: 0.0375 },
  "qwen/qwen4-35b-a3b": { in: 0.024, out: 0.144, cachedIn: 0.005 },
};

const OPENROUTER_DEFAULT_PILOTS = new Set(["meta/muse-ember-1.1", "meta/muse-ember"]);

const PROVIDER_DEFAULTS = {
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "meta/muse-ember-1.1",
    wire: "chat",
    vendors: [],
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.4-mini",
    wire: "chat",
    vendors: ["openai"],
  },
  anthropic: {
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-haiku-5-5",
    wire: "anthropic",
    vendors: ["anthropic"],
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-3.8-flash",
    wire: "gemini",
    vendors: ["google", "gemini"],
  },
  ollama: {
    baseUrl: "http://127.0.0.1:11434/v1",
    defaultModel: "qwen3:8b",
    wire: "chat",
    vendors: ["ollama"],
  },
  custom: {
    baseUrl: "",
    defaultModel: "gpt-5.4-mini",
    wire: "chat",
    vendors: [],
  },
};

const CANONICAL_PROVIDER_ORIGINS = {
  openrouter: "https://openrouter.ai",
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
};

function trimTrailingSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

function getUrlOrigin(rawUrl) {
  try {
    return new URL(String(rawUrl || "").trim()).origin;
  } catch {
    return "";
  }
}

function isCanonicalProviderOrigin(provider, baseUrl) {
  const expected = CANONICAL_PROVIDER_ORIGINS[provider];
  if (!expected) return false;
  return getUrlOrigin(baseUrl) === expected;
}

function getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl = false } = {}) {
  if (!keys || typeof keys !== "object") return "";
  if (allowOpenAiBaseUrl) {
    return trimTrailingSlash(keys.falconetLlmBaseUrl || keys.openaiBaseUrl || keys.llmBaseUrl || "");
  }
  if (typeof keys.falconetLlmBaseUrl === "string") {
    return trimTrailingSlash(keys.falconetLlmBaseUrl);
  }
  if (keys.openaiBaseUrl && keys.llmBaseUrl === keys.openaiBaseUrl) {
    return "";
  }
  return trimTrailingSlash(keys.llmBaseUrl || "");
}

function resolveKeyForEndpoint(provider, baseUrl, keys) {
  if (!keys || typeof keys !== "object") return "";
  if (provider === "ollama") {
    return keys.ollamaApiKey || "ollama";
  }
  if (provider === "custom") {
    return keys.llmApiKey || (isLocalBaseUrl(baseUrl) ? "local" : "");
  }
  const isCanonical = isCanonicalProviderOrigin(provider, baseUrl);
  if (provider === "openrouter") {
    return isCanonical ? (keys.openrouterKey || keys.llmApiKey || "") : (keys.llmApiKey || "");
  }
  if (provider === "openai") {
    return isCanonical ? (keys.openaiKey || keys.llmApiKey || "") : (keys.llmApiKey || "");
  }
  if (provider === "anthropic") {
    return isCanonical ? (keys.anthropicKey || keys.llmApiKey || "") : (keys.llmApiKey || "");
  }
  if (provider === "gemini") {
    return isCanonical ? (keys.geminiKey || keys.llmApiKey || "") : (keys.llmApiKey || "");
  }
  return "";
}

function normalizeOllamaBaseUrl(rawHost) {
  let host = trimTrailingSlash(rawHost);
  if (!host) return "http://127.0.0.1:11434/v1";
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  if (/\/v1$/i.test(host)) return host;
  return `${host}/v1`;
}

function isLocalBaseUrl(url) {
  const s = String(url || "").toLowerCase();
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/.test(s);
}

/**
 * Strips an OpenRouter-style vendor prefix (e.g. `openai/gpt-5.4-mini` -> `gpt-5.4-mini`)
 * and replaces incompatible OpenRouter default pilot slugs (`meta/muse-ember-1.1`) with `fallback`.
 */
export function stripVendorPrefix(model, fallback = "", expectedVendors = []) {
  const raw = String(model || "").trim();
  if (!raw) return fallback;
  if (OPENROUTER_DEFAULT_PILOTS.has(raw.toLowerCase())) return fallback;
  const slash = raw.indexOf("/");
  if (slash <= 0) return raw;
  const vendor = raw.slice(0, slash).toLowerCase();
  const rest = raw.slice(slash + 1).trim();
  if (!rest) return fallback;
  if (Array.isArray(expectedVendors) && expectedVendors.length > 0) {
    if (expectedVendors.includes(vendor)) return rest;
    return fallback;
  }
  return rest;
}

function resolveDefaultModelForProvider(provider, keys, fallback) {
  const rawPilot = String(keys?.pilotModel || "").trim();
  if (provider === "openrouter") {
    return rawPilot || fallback;
  }
  if (provider === "custom") {
    if (!rawPilot) return fallback;
    if (OPENROUTER_DEFAULT_PILOTS.has(rawPilot.toLowerCase()) && !keys?.pilotModelExplicit) {
      return fallback;
    }
    return rawPilot;
  }
  const vendors = PROVIDER_DEFAULTS[provider]?.vendors || [];
  return stripVendorPrefix(rawPilot, fallback, vendors);
}

/**
 * Resolves the active LLM backend from runtime keys.
 *
 * Auto-detection priority when `keys.llmProvider === "auto"`:
 *   1. `keys.llmBaseUrl` -> custom OpenAI-compatible server
 *   2. `keys.openrouterKey` -> OpenRouter
 *   3. `keys.openaiKey` -> OpenAI
 *   4. `keys.anthropicKey` -> Anthropic
 *   5. `keys.geminiKey` -> Google Gemini
 *   6. `keys.ollamaHost` -> Ollama local
 *
 * Also honors explicit `FALCONET_LLM_PROVIDER=openrouter|openai|anthropic|gemini|ollama|custom`.
 * Returns `null` when no LLM backend is configured.
 */
export function resolveLlmBackend(keys = null) {
  if (!keys || typeof keys !== "object") return null;
  const pref = String(keys.llmProvider || "auto").trim().toLowerCase();
  const requestedWire = String(keys.llmWire || "chat").trim().toLowerCase();
  const openaiWire = requestedWire === "responses" ? "responses" : "chat";

  if (pref === "custom") {
    const baseUrl = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: true });
    if (!baseUrl) return null;
    return {
      provider: "custom",
      baseUrl,
      apiKey: resolveKeyForEndpoint("custom", baseUrl, keys),
      defaultModel: resolveDefaultModelForProvider("custom", keys, "gpt-5.4-mini"),
      wire: requestedWire === "responses" ? "responses" : "chat",
    };
  }

  if (pref === "openrouter") {
    const customBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: false });
    const baseUrl = customBase || "https://openrouter.ai/api/v1";
    const apiKey = resolveKeyForEndpoint("openrouter", baseUrl, keys);
    if (!apiKey) return null;
    return {
      provider: "openrouter",
      baseUrl,
      apiKey,
      defaultModel: resolveDefaultModelForProvider("openrouter", keys, "meta/muse-ember-1.1"),
      wire: "chat",
    };
  }

  if (pref === "openai") {
    const customBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: true });
    const baseUrl = customBase || "https://api.openai.com/v1";
    const apiKey = resolveKeyForEndpoint("openai", baseUrl, keys);
    if (!apiKey) return null;
    return {
      provider: "openai",
      baseUrl,
      apiKey,
      defaultModel: resolveDefaultModelForProvider("openai", keys, "gpt-5.4-mini"),
      wire: openaiWire,
    };
  }

  if (pref === "anthropic") {
    const customBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: false });
    const baseUrl = customBase || "https://api.anthropic.com/v1";
    const apiKey = resolveKeyForEndpoint("anthropic", baseUrl, keys);
    if (!apiKey) return null;
    return {
      provider: "anthropic",
      baseUrl,
      apiKey,
      defaultModel: resolveDefaultModelForProvider("anthropic", keys, "claude-haiku-5-5"),
      wire: "anthropic",
    };
  }

  if (pref === "gemini") {
    const customBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: false });
    const baseUrl = customBase || "https://generativelanguage.googleapis.com/v1beta";
    const apiKey = resolveKeyForEndpoint("gemini", baseUrl, keys);
    if (!apiKey) return null;
    return {
      provider: "gemini",
      baseUrl,
      apiKey,
      defaultModel: resolveDefaultModelForProvider("gemini", keys, "gemini-3.8-flash"),
      wire: "gemini",
    };
  }

  if (pref === "ollama") {
    const customBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: false });
    const baseUrl = normalizeOllamaBaseUrl(keys.ollamaHost || customBase || "http://127.0.0.1:11434");
    return {
      provider: "ollama",
      baseUrl,
      apiKey: resolveKeyForEndpoint("ollama", baseUrl, keys),
      defaultModel: resolveDefaultModelForProvider("ollama", keys, "qwen3:8b"),
      wire: "chat",
    };
  }

  // Auto-detection priority
  const autoBaseUrl = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: true });
  if (autoBaseUrl) {
    return {
      provider: "custom",
      baseUrl: autoBaseUrl,
      apiKey: resolveKeyForEndpoint("custom", autoBaseUrl, keys),
      defaultModel: resolveDefaultModelForProvider("custom", keys, "gpt-5.4-mini"),
      wire: openaiWire,
    };
  }
  if (keys.openrouterKey) {
    return {
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: keys.openrouterKey,
      defaultModel: resolveDefaultModelForProvider("openrouter", keys, "meta/muse-ember-1.1"),
      wire: "chat",
    };
  }
  if (keys.openaiKey) {
    return {
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: keys.openaiKey,
      defaultModel: resolveDefaultModelForProvider("openai", keys, "gpt-5.4-mini"),
      wire: openaiWire,
    };
  }
  if (keys.anthropicKey) {
    return {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: keys.anthropicKey,
      defaultModel: resolveDefaultModelForProvider("anthropic", keys, "claude-haiku-5-5"),
      wire: "anthropic",
    };
  }
  if (keys.geminiKey) {
    return {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: keys.geminiKey,
      defaultModel: resolveDefaultModelForProvider("gemini", keys, "gemini-3.8-flash"),
      wire: "gemini",
    };
  }
  if (keys.ollamaHost) {
    return {
      provider: "ollama",
      baseUrl: normalizeOllamaBaseUrl(keys.ollamaHost),
      apiKey: keys.ollamaApiKey || "ollama",
      defaultModel: resolveDefaultModelForProvider("ollama", keys, "qwen3:8b"),
      wire: "chat",
    };
  }

  return null;
}

export function hasAnyLlmBackend(keys = null) {
  return Boolean(resolveLlmBackend(keys));
}

export function estimateUniversalCostUsd(model, usage = null, { provider = "", baseUrl = "" } = {}) {
  if (!usage || typeof usage !== "object") return 0;
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost > 0) {
    return usage.cost;
  }
  if (provider === "ollama" || isLocalBaseUrl(baseUrl)) return 0;
  const key = String(model || "").toLowerCase().split(":")[0];
  const rates =
    UNIVERSAL_MODEL_RATES_PER_1M[key] ||
    (provider === "openrouter" ? UNIVERSAL_MODEL_RATES_PER_1M["meta/muse-ember-1.1"] : null);
  if (!rates) return 0;
  const promptToks = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? 0);
  const cachedToks = Number(
    usage.prompt_tokens_details?.cached_tokens ??
      usage.input_tokens_details?.cached_tokens ??
      usage.cache_read_input_tokens ??
      usage.cachedContentTokenCount ??
      0
  );
  const uncachedIn = Math.max(0, promptToks - cachedToks);
  const outToks = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? 0);
  return (uncachedIn * rates.in + cachedToks * (rates.cachedIn ?? rates.in) + outToks * rates.out) / 1_000_000;
}

function normalizeModelsForProvider(models, provider, defaultModel, keys) {
  const input = Array.isArray(models) ? models.filter(Boolean) : [];
  if (provider === "openrouter") {
    return [...new Set([...input, defaultModel].filter(Boolean))];
  }
  if (provider === "custom") {
    const cleaned = input.filter((m) => {
      if (OPENROUTER_DEFAULT_PILOTS.has(String(m).toLowerCase()) && !keys?.pilotModelExplicit) return false;
      return true;
    });
    return [...new Set((cleaned.length ? cleaned : [defaultModel]).filter(Boolean))];
  }
  const vendors = PROVIDER_DEFAULTS[provider]?.vendors || [];
  const cleaned = input
    .map((m) => stripVendorPrefix(m, "", vendors))
    .filter(Boolean);
  return [...new Set((cleaned.length ? cleaned : [defaultModel]).filter(Boolean))];
}

function splitSystemAndTurns(messages = []) {
  const systemParts = [];
  const turns = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user").toLowerCase();
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
    if (role === "system" || role === "developer") {
      if (content.trim()) systemParts.push(content.trim());
    } else {
      turns.push({ role: role === "assistant" ? "assistant" : "user", content });
    }
  }
  return {
    system: systemParts.join("\n\n"),
    turns: turns.length ? turns : [{ role: "user", content: "" }],
  };
}

function extractChatMessageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractResponsesApiText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }
  const chunks = [];
  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (typeof item?.text === "string" && item.text.trim()) {
        chunks.push(item.text);
      }
      if (Array.isArray(item?.content)) {
        for (const block of item.content) {
          if (typeof block?.text === "string" && block.text.trim()) {
            chunks.push(block.text);
          }
        }
      }
    }
  }
  return chunks.join("\n");
}

function extractAnthropicText(data) {
  if (!Array.isArray(data?.content)) return "";
  return data.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => !p?.thought && typeof p?.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function appendEndpoint(baseUrl, suffix) {
  const clean = trimTrailingSlash(baseUrl);
  if (clean.toLowerCase().endsWith(suffix.toLowerCase())) return clean;
  return `${clean}${suffix}`;
}

function isOpenAiReasoningModel(model) {
  return /^(?:o[1-9]|gpt-5|gpt-6)/i.test(String(model || "").trim());
}

function sanitizeErrorSnippet(text, secret) {
  return redactSecrets(String(text || ""), secret ? [secret] : []).slice(0, 180);
}

async function runChatWire({
  endpoint,
  provider,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  reasoningEffort,
  jsonMode,
  signal,
  fetchImpl,
}) {
  const isOpenRouter = provider === "openrouter";
  const isOpenAi = provider === "openai";
  const eff = String(reasoningEffort || "low").toLowerCase();
  const wantsReasoning = Boolean(eff && eff !== "none" && eff !== "off" && eff !== "false");
  const headroom = isOpenRouter
    ? eff === "high"
      ? 6000
      : eff === "medium"
        ? 3500
        : eff === "low"
          ? 1400
          : eff === "minimal"
            ? 950
            : 0
    : 0;
  const effectiveMax = Math.min(12_000, Math.max(400, Number(maxTokens || 1600)) + headroom);

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (isOpenRouter) {
    headers["HTTP-Referer"] = "https://falconet.dev";
    headers["X-Title"] = "falconet-pilot";
  }

  const sendReq = async ({
    useJson = Boolean(jsonMode),
    orEffort = isOpenRouter && wantsReasoning ? eff : "",
    oaiEffort = isOpenAi && wantsReasoning && isOpenAiReasoningModel(model) ? eff : "",
    useMaxCompletionTokens = false,
    includeTemperature = true,
  } = {}) => {
    const body = { model, messages };
    if (useMaxCompletionTokens) body.max_completion_tokens = effectiveMax;
    else body.max_tokens = effectiveMax;
    if (includeTemperature) body.temperature = temperature;
    if (isOpenRouter) body.provider = { data_collection: "deny" };
    if (orEffort) body.reasoning = { effort: orEffort };
    if (oaiEffort) body.reasoning_effort = oaiEffort;
    if (useJson) body.response_format = { type: "json_object" };

    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  };

  const state = {
    useJson: Boolean(jsonMode),
    orEffort: isOpenRouter && wantsReasoning ? eff : "",
    oaiEffort: isOpenAi && wantsReasoning && isOpenAiReasoningModel(model) ? eff : "",
    useMaxCompletionTokens: false,
    includeTemperature: !(isOpenAi && isOpenAiReasoningModel(model) && wantsReasoning),
  };

  let resp = await sendReq(state);
  // Up to 2 targeted HTTP 400 compatibility retries so local Ollama / vLLM / custom servers always work
  for (let attempt = 0; attempt < 2 && !resp.ok && resp.status === 400; attempt++) {
    const txt = await resp.text().catch(() => "");
    let changed = false;

    if (/reasoning|effort/i.test(txt)) {
      if (isOpenRouter && state.orEffort && state.orEffort !== "low" && attempt === 0) {
        state.orEffort = "low";
        changed = true;
      } else if (state.orEffort || state.oaiEffort) {
        state.orEffort = "";
        state.oaiEffort = "";
        changed = true;
      }
    }
    if (state.useJson && /response_format|json_object|json_schema|structured/i.test(txt)) {
      state.useJson = false;
      changed = true;
    }
    if (!state.useMaxCompletionTokens && /max_completion_tokens/i.test(txt)) {
      state.useMaxCompletionTokens = true;
      changed = true;
    }
    if (state.includeTemperature && /temperature/i.test(txt)) {
      state.includeTemperature = false;
      changed = true;
    }
    // Generic fallback for terse 400 errors from Ollama/vLLM/custom OpenAI-compatible servers
    if (!changed && !isOpenRouter && (state.useJson || state.oaiEffort || state.orEffort)) {
      state.useJson = false;
      state.oaiEffort = "";
      state.orEffort = "";
      changed = true;
    }
    if (!changed) {
      return { ok: false, status: 400, errorText: txt };
    }
    resp = await sendReq(state);
  }

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    return { ok: false, status: resp.status, errorText: txt };
  }

  const data = await resp.json();
  const choice = data?.choices?.[0] || {};
  const content = extractChatMessageText(choice?.message?.content);
  const usage = data?.usage || {};
  const promptToks = Number(usage.prompt_tokens || 0);
  const completionToks = Number(usage.completion_tokens || 0);
  return {
    ok: true,
    model: data?.model || model,
    content,
    finishReason: choice?.finish_reason || "",
    rawUsage: usage,
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: Number(usage.total_tokens || promptToks + completionToks),
    },
  };
}

async function runResponsesWire({
  endpoint,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  reasoningEffort,
  jsonMode,
  signal,
  fetchImpl,
}) {
  const { system, turns } = splitSystemAndTurns(messages);
  const eff = String(reasoningEffort || "low").toLowerCase();
  const wantsReasoning = Boolean(eff && eff !== "none" && eff !== "off" && eff !== "false");
  const effectiveMax = Math.min(12_000, Math.max(400, Number(maxTokens || 1600)));

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const input = turns.map((t) => ({ role: t.role, content: t.content }));
  const instructions =
    jsonMode && !/json/i.test(system) && !turns.some((t) => /json/i.test(t.content))
      ? `${system ? `${system}\n\n` : ""}Return a valid JSON object.`
      : system;

  const state = {
    useJson: Boolean(jsonMode),
    effort: wantsReasoning ? eff : "",
    includeTemperature: !wantsReasoning,
  };

  const sendReq = async () => {
    const body = {
      model,
      ...(instructions ? { instructions } : {}),
      input,
      max_output_tokens: effectiveMax,
      ...(state.useJson ? { text: { format: { type: "json_object" } } } : {}),
      ...(state.effort ? { reasoning: { effort: state.effort } } : {}),
      ...(state.includeTemperature ? { temperature } : {}),
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  };

  let resp = await sendReq();
  for (let attempt = 0; attempt < 2 && !resp.ok && resp.status === 400; attempt++) {
    const txt = await resp.text().catch(() => "");
    let changed = false;
    if (state.effort && /reasoning|effort/i.test(txt)) {
      state.effort = "";
      changed = true;
    }
    if (state.useJson && /text|format|json_object/i.test(txt)) {
      state.useJson = false;
      changed = true;
    }
    if (state.includeTemperature && /temperature/i.test(txt)) {
      state.includeTemperature = false;
      changed = true;
    }
    if (!changed) return { ok: false, status: 400, errorText: txt };
    resp = await sendReq();
  }

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    return { ok: false, status: resp.status, errorText: txt };
  }

  const data = await resp.json();
  const content = extractResponsesApiText(data);
  const usage = data?.usage || {};
  const promptToks = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
  const completionToks = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
  return {
    ok: true,
    model: data?.model || model,
    content,
    finishReason: data?.status || "",
    rawUsage: usage,
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: Number(usage.total_tokens || promptToks + completionToks),
    },
  };
}

async function runAnthropicWire({
  endpoint,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  jsonMode,
  signal,
  fetchImpl,
}) {
  const { system, turns } = splitSystemAndTurns(messages);
  const finalSystem =
    jsonMode && !/valid json/i.test(system)
      ? `${system ? `${system}\n\n` : ""}Return ONLY a valid JSON object with no markdown fences.`
      : system;
  const effectiveMax = Math.min(8192, Math.max(400, Number(maxTokens || 1600)));

  const headers = {
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
  };

  const sendReq = async (includeTemperature = true) => {
    const body = {
      model,
      max_tokens: effectiveMax,
      ...(includeTemperature ? { temperature } : {}),
      ...(finalSystem ? { system: finalSystem } : {}),
      messages: turns,
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  };

  let resp = await sendReq(true);
  if (!resp.ok && resp.status === 400) {
    const txt = await resp.text().catch(() => "");
    if (/temperature/i.test(txt)) {
      resp = await sendReq(false);
    } else {
      return { ok: false, status: 400, errorText: txt };
    }
  }

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    return { ok: false, status: resp.status, errorText: txt };
  }

  const data = await resp.json();
  const content = extractAnthropicText(data);
  const usage = data?.usage || {};
  const promptToks = Number(usage.input_tokens || 0);
  const completionToks = Number(usage.output_tokens || 0);
  return {
    ok: true,
    model: data?.model || model,
    content,
    finishReason: data?.stop_reason || "",
    rawUsage: usage,
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: promptToks + completionToks,
    },
  };
}

async function runGeminiWire({
  baseUrl,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  jsonMode,
  signal,
  fetchImpl,
}) {
  const { system, turns } = splitSystemAndTurns(messages);
  const effectiveMax = Math.min(8192, Math.max(400, Number(maxTokens || 1600)));
  const cleanBase = trimTrailingSlash(baseUrl);
  const endpoint = `${cleanBase}/models/${encodeURIComponent(model)}:generateContent`;

  const contents = turns.map((t) => ({
    role: t.role === "assistant" ? "model" : "user",
    parts: [{ text: t.content }],
  }));

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["x-goog-api-key"] = apiKey;

  const sendReq = async (useJsonMime = Boolean(jsonMode)) => {
    const body = {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: effectiveMax,
        ...(useJsonMime ? { responseMimeType: "application/json" } : {}),
      },
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  };

  let resp = await sendReq(Boolean(jsonMode));
  if (!resp.ok && resp.status === 400 && jsonMode) {
    const txt = await resp.text().catch(() => "");
    if (/responseMimeType|json/i.test(txt)) {
      resp = await sendReq(false);
    } else {
      return { ok: false, status: 400, errorText: txt };
    }
  }

  if (!resp.ok) {
    const txt = await resp.text().catch(() => "");
    return { ok: false, status: resp.status, errorText: txt };
  }

  const data = await resp.json();
  const content = extractGeminiText(data);
  const usageMeta = data?.usageMetadata || {};
  const promptToks = Number(usageMeta.promptTokenCount || 0);
  const completionToks = Number(usageMeta.candidatesTokenCount || 0);
  return {
    ok: true,
    model: data?.modelVersion || model,
    content,
    finishReason: data?.candidates?.[0]?.finishReason || "",
    rawUsage: usageMeta,
    usage: {
      prompt_tokens: promptToks,
      completion_tokens: completionToks,
      total_tokens: Number(usageMeta.totalTokenCount || promptToks + completionToks),
    },
  };
}

/**
 * Universal JSON LLM caller supporting OpenRouter, OpenAI (Chat + Responses),
 * Anthropic native Messages, Google Gemini native API, Ollama, and any custom
 * OpenAI-compatible server.
 */
export async function callUniversalLlmJson({
  messages,
  keys = null,
  apiKey = "",
  provider = "",
  baseUrl = "",
  wire = "",
  models = [],
  maxTokens = 1600,
  temperature = 0.0,
  reasoningEffort = "low",
  timeoutMs = 15_000,
  jsonMode = true,
  fetchImpl = fetch,
}) {
  const resolved = keys ? resolveLlmBackend(keys) : null;
  const explicitProvider = String(provider || "").trim().toLowerCase();
  const keysProvider = String(keys?.llmProvider || "").trim().toLowerCase();
  const effProvider =
    explicitProvider ||
    resolved?.provider ||
    (keysProvider && keysProvider !== "auto" ? keysProvider : "") ||
    (baseUrl ? "custom" : apiKey ? "openrouter" : "");

  if (!effProvider) {
    return {
      ok: false,
      provider: "",
      error: "No LLM provider configured (set OPENROUTER_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, OLLAMA_HOST, or FALCONET_LLM_BASE_URL)",
      elapsed_ms: 0,
      cost_usd: 0,
    };
  }

  const defaults = PROVIDER_DEFAULTS[effProvider] || PROVIDER_DEFAULTS.custom;
  const providerMatchesResolved = Boolean(resolved && resolved.provider === effProvider);
  const allowOpenAiBase = effProvider === "openai" || effProvider === "custom";
  const configuredCustomBase = getConfiguredBaseUrl(keys, { allowOpenAiBaseUrl: allowOpenAiBase });

  const effBaseUrl = trimTrailingSlash(
    baseUrl ||
      (providerMatchesResolved ? resolved.baseUrl : "") ||
      (effProvider === "ollama"
        ? normalizeOllamaBaseUrl(keys?.ollamaHost || configuredCustomBase || "")
        : configuredCustomBase || defaults.baseUrl)
  );
  const effApiKey =
    apiKey ||
    resolveKeyForEndpoint(effProvider, effBaseUrl, keys);

  const requiresKey = ["openrouter", "openai", "anthropic", "gemini"].includes(effProvider);
  if (requiresKey && !effApiKey) {
    return {
      ok: false,
      provider: effProvider,
      error: `Missing API key for LLM provider "${effProvider}"`,
      elapsed_ms: 0,
      cost_usd: 0,
    };
  }
  if (!effBaseUrl) {
    return {
      ok: false,
      provider: effProvider,
      error: `Missing base URL for LLM provider "${effProvider}"`,
      elapsed_ms: 0,
      cost_usd: 0,
    };
  }

  const explicitWire = String(wire || "").trim().toLowerCase();
  let effWire =
    explicitWire ||
    (providerMatchesResolved ? resolved.wire : "") ||
    defaults.wire;
  if (effProvider === "anthropic" && !explicitWire) effWire = "anthropic";
  if (effProvider === "gemini" && !explicitWire) effWire = "gemini";

  const defaultModel =
    (providerMatchesResolved ? resolved.defaultModel : "") ||
    resolveDefaultModelForProvider(effProvider, keys, defaults.defaultModel);
  const modelChain = normalizeModelsForProvider(models, effProvider, defaultModel, keys);
  const errors = [];

  for (const model of modelChain) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = performance.now();
    try {
      let wireRes;
      if (effWire === "responses") {
        wireRes = await runResponsesWire({
          endpoint: appendEndpoint(effBaseUrl, "/responses"),
          apiKey: effApiKey,
          model,
          messages,
          maxTokens,
          temperature,
          reasoningEffort,
          jsonMode,
          signal: ctrl.signal,
          fetchImpl,
        });
      } else if (effWire === "anthropic") {
        wireRes = await runAnthropicWire({
          endpoint: appendEndpoint(effBaseUrl, "/messages"),
          apiKey: effApiKey,
          model,
          messages,
          maxTokens,
          temperature,
          jsonMode,
          signal: ctrl.signal,
          fetchImpl,
        });
      } else if (effWire === "gemini") {
        wireRes = await runGeminiWire({
          baseUrl: effBaseUrl,
          apiKey: effApiKey,
          model,
          messages,
          maxTokens,
          temperature,
          jsonMode,
          signal: ctrl.signal,
          fetchImpl,
        });
      } else {
        wireRes = await runChatWire({
          endpoint: appendEndpoint(effBaseUrl, "/chat/completions"),
          provider: effProvider,
          apiKey: effApiKey,
          model,
          messages,
          maxTokens,
          temperature,
          reasoningEffort,
          jsonMode,
          signal: ctrl.signal,
          fetchImpl,
        });
      }

      if (!wireRes.ok) {
        errors.push(`${model}: HTTP ${wireRes.status} ${sanitizeErrorSnippet(wireRes.errorText, effApiKey)}`);
        continue;
      }

      const content = String(wireRes.content || "");
      const parsed = jsonMode ? parseJsonObject(content) : content;
      if (jsonMode && !parsed) {
        errors.push(`${model}: invalid JSON output (finish=${wireRes.finishReason}, len=${content.length})`);
        continue;
      }

      const costUsd = estimateUniversalCostUsd(wireRes.model || model, wireRes.rawUsage, {
        provider: effProvider,
        baseUrl: effBaseUrl,
      });

      return {
        ok: true,
        model: wireRes.model || model,
        provider: effProvider,
        wire: effWire,
        elapsed_ms: Math.round(performance.now() - t0),
        data: parsed,
        raw: content,
        usage: wireRes.usage,
        cost_usd: Number(costUsd.toFixed(6)),
      };
    } catch (err) {
      const msg = err?.name === "AbortError" ? "timeout" : sanitizeErrorSnippet(err?.message || err, effApiKey);
      errors.push(`${model}: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    provider: effProvider,
    wire: effWire,
    error: errors.join("; "),
    elapsed_ms: 0,
    cost_usd: 0,
  };
}
