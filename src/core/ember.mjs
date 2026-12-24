/**
 * Muse Ember 1.1 OpenRouter Client (`src/core/ember.mjs`).
 *
 * Uses `meta/muse-ember-1.1` ($0.07/1M in, $0.35/1M out, $0.002/1M cached)
 * as the ultra-fast, ultra-cheap pilot for evidence synthesis and adaptive hop-2 decisions.
 * Pure Web-standard ESM (zero Node dependencies).
 */
import { parseJsonObject, redactSecrets } from "./utils.mjs";
import { callUniversalLlmJson, resolveLlmBackend } from "./llm.mjs";

export const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

export const PILOT_MODEL_CHAIN = [
  "meta/muse-ember-1.1",
  "meta/muse-ember",
];

// USD per 1M tokens
export const MODEL_RATES_PER_1M = {
  "meta/muse-ember-1.1": { in: 0.07, out: 0.35, cachedIn: 0.002 },
  "meta/muse-ember": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "openai/gpt-6-luna-pro": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "openai/gpt-6-luna": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "anthropic/claude-haiku-5.5": { in: 0.10, out: 0.50, cachedIn: 0.01 },
  "deepseek/deepseek-v4.1-flash": { in: 0.13, out: 0.59, cachedIn: 0.02 },
  "google/gemini-3.8-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "google/gemini-3.7-flash": { in: 0.75, out: 3.75, cachedIn: 0.075 },
  "qwen/qwen4-35b-a3b": { in: 0.024, out: 0.144, cachedIn: 0.005 },
  "anthropic/claude-opus-5.5": { in: 4.0, out: 20.0, cachedIn: 0.4 },
  "anthropic/claude-sonnet-5.5": { in: 3.0, out: 15.0, cachedIn: 0.3 },
};

export function estimateChatCostUsd(model, usage = null) {
  if (!usage || typeof usage !== "object") return 0;
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost > 0) {
    return usage.cost;
  }
  const base = String(model || "").toLowerCase().split(":")[0];
  const rates = MODEL_RATES_PER_1M[base] || MODEL_RATES_PER_1M["meta/muse-ember-1.1"];
  const promptToks = Number(usage.prompt_tokens || 0);
  const cachedToks = Number(usage.prompt_tokens_details?.cached_tokens || 0);
  const uncachedIn = Math.max(0, promptToks - cachedToks);
  const outToks = Number(usage.completion_tokens || 0);
  return (uncachedIn * rates.in + cachedToks * (rates.cachedIn ?? rates.in) + outToks * rates.out) / 1_000_000;
}

function extractChoiceContent(rawContent) {
  if (typeof rawContent === "string") return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          part &&
          typeof part === "object" &&
          part.type !== "thinking" &&
          part.type !== "reasoning" &&
          typeof part.text === "string"
        ) {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export async function callEmberJson({
  messages,
  apiKey = "",
  keys = null,
  provider = "",
  baseUrl = "",
  wire = "",
  models = PILOT_MODEL_CHAIN,
  maxTokens = 1600,
  temperature = 0.0,
  reasoningEffort = "low",
  timeoutMs = 15_000,
  jsonMode = true,
  fetchImpl = fetch,
}) {
  const explicitProvider = String(provider || "").trim().toLowerCase();
  const explicitWire = String(wire || "").trim().toLowerCase();
  const keysProvider = String(keys?.llmProvider || "").trim().toLowerCase();
  const resolved = keys ? resolveLlmBackend(keys) : null;
  const hasCustomOrBase = Boolean(
    keys?.falconetLlmBaseUrl ||
      (keys?.llmBaseUrl && (!keys?.openaiBaseUrl || keys.llmBaseUrl !== keys.openaiBaseUrl))
  );

  // Delegate to universal LLM client whenever a non-OpenRouter provider, custom baseUrl, or non-chat wire is active
  const useUniversal =
    (explicitProvider && explicitProvider !== "openrouter") ||
    (keysProvider && keysProvider !== "auto" && keysProvider !== "openrouter") ||
    Boolean(baseUrl) ||
    hasCustomOrBase ||
    (explicitWire && explicitWire !== "chat") ||
    Boolean(resolved && (resolved.provider !== "openrouter" || resolved.baseUrl !== "https://openrouter.ai/api/v1"));

  if (useUniversal) {
    const delegatedApiKey =
      apiKey && keys && apiKey === keys.openrouterKey
        ? ""
        : apiKey;
    return callUniversalLlmJson({
      messages,
      keys,
      apiKey: delegatedApiKey,
      provider: explicitProvider,
      baseUrl,
      wire: explicitWire,
      models,
      maxTokens,
      temperature,
      reasoningEffort,
      timeoutMs,
      jsonMode,
      fetchImpl,
    });
  }

  const effectiveKey = apiKey || resolved?.apiKey || "";
  if (!effectiveKey) {
    return {
      ok: false,
      error: "OPENROUTER_API_KEY is not set (or configure OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, OLLAMA_HOST, or FALCONET_LLM_BASE_URL)",
      elapsed_ms: 0,
      cost_usd: 0,
    };
  }

  const uniqueModels = [...new Set(models.filter(Boolean))];
  const errors = [];

  // OpenRouter counts reasoning tokens inside max_tokens: reserve clean headroom so JSON never truncates
  const eff = String(reasoningEffort || "low").toLowerCase();
  const headroom = eff === "high" ? 6000 : eff === "medium" ? 3500 : eff === "low" ? 1400 : eff === "minimal" ? 950 : 0;
  const effectiveMax = Math.min(12_000, Math.max(400, Number(maxTokens || 1600)) + headroom);

  for (const model of uniqueModels) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = performance.now();
    try {
      const sendReq = async (useJson, overrideEffort = eff) => {
        const body = {
          model,
          messages,
          max_tokens: effectiveMax,
          temperature,
          provider: { data_collection: "deny" },
        };
        if (overrideEffort && overrideEffort !== "none" && overrideEffort !== "off" && overrideEffort !== "false") {
          body.reasoning = { effort: overrideEffort };
        }
        if (useJson) body.response_format = { type: "json_object" };

        return fetchImpl(OPENROUTER_CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${effectiveKey}`,
            "Content-Type": "application/json",
            "HTTP-Referer": "https://falconet.dev",
            "X-Title": "falconet-pilot",
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
      };

      let resp = await sendReq(Boolean(jsonMode), eff);
      if (!resp.ok && resp.status === 400) {
        const txt = await resp.text().catch(() => "");
        if (/reasoning|effort/i.test(txt)) {
          resp = await sendReq(Boolean(jsonMode), "none");
        } else if (jsonMode && /response_format|json_object/i.test(txt)) {
          resp = await sendReq(false, eff);
        } else {
          errors.push(`${model}: HTTP 400 ${redactSecrets(txt, [effectiveKey]).slice(0, 140)}`);
          continue;
        }
      }
      if (!resp.ok) {
        const txt = await resp.text().catch(() => "");
        errors.push(`${model}: HTTP ${resp.status} ${redactSecrets(txt, [effectiveKey]).slice(0, 140)}`);
        continue;
      }

      const data = await resp.json();
      const choice = data?.choices?.[0] || {};
      const content = extractChoiceContent(choice?.message?.content);
      const parsed = parseJsonObject(content);
      const usage = data?.usage || {};
      const costUsd = estimateChatCostUsd(data?.model || model, usage);

      if (!parsed) {
        errors.push(`${model}: invalid JSON output (finish=${choice?.finish_reason}, len=${content.length})`);
        continue;
      }

      return {
        ok: true,
        model: data?.model || model,
        provider: "openrouter",
        elapsed_ms: Math.round(performance.now() - t0),
        data: parsed,
        raw: content,
        usage: {
          prompt_tokens: Number(usage.prompt_tokens || 0),
          completion_tokens: Number(usage.completion_tokens || 0),
          total_tokens: Number(usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0))),
        },
        cost_usd: Number(costUsd.toFixed(6)),
      };
    } catch (err) {
      const msg = err?.name === "AbortError" ? "timeout" : redactSecrets(err?.message || err, [effectiveKey]).slice(0, 180);
      errors.push(`${model}: ${msg}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    provider: "openrouter",
    error: redactSecrets(errors.join("; "), [effectiveKey]),
    elapsed_ms: 0,
    cost_usd: 0,
  };
}
